import AVFoundation
import SwiftUI
import MelonKit

/// One file of a Space: code and text in a highlighted, scrollable, editable view; video and audio streamed from the
/// computer as they play; images, SVG, PDF and QuickLook documents previewed from a local copy; anything else offered
/// to save. Saving text checks the file's mtime first so a change made on the computer since it was opened isn't
/// silently overwritten. A file that isn't there offers the files of that name elsewhere in the Space.
struct FileEditorView: View {
    let ctx: ToolContext
    let path: String
    /// Other places the file may be (a link's path taken from the Space's folder instead of the agent's): the first
    /// that exists opens when `path` doesn't.
    var fallbacks: [String] = []

    enum Phase: Equatable {
        case loading
        case text
        /// A big file: ask before copying it to the phone to show it.
        case confirm
        case downloading(Int64)
        case preview(URL)
        /// Video or audio playing from the computer (`player`).
        case streaming
        /// Downloaded, but nothing on the phone can show it.
        case noPreview(URL)
        /// Not there: `suggestions` are files of the same name elsewhere.
        case missing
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
    /// Not UTF-8 text: shown, never edited (saving would replace the bytes that couldn't be read).
    @State private var lossy = false
    @State private var contentID = 0
    @State private var controller = CodeEditorController()
    @State private var image: UIImage?
    @State private var editing = false
    @State private var saving = false
    @State private var conflict = false
    @State private var message: String?
    @State private var actions = FileActions()
    @State private var downloadTask: Task<Void, Never>?
    @State private var player: AVPlayer?
    @State private var stream: RemoteMediaStream?
    /// The file shown: `path`, or the fallback that exists.
    @State private var openPath: String?
    @State private var suggestions: [String]?
    @State private var suggestion: String?
    /// A Markdown file shows its source instead of the rendered document while being read (the preview is the default).
    @State private var markdownSource = false
    /// …and the rendered document of the unsaved text instead of the source while being edited.
    @State private var markdownEditPreview = false
    @AppStorage("files.wrapLines") private var wraps = true
    @AppStorage("files.lineNumbers") private var lineNumbers = true

    private static var cache: FileCache { FileCaches.previews }

    private var shownPath: String { openPath ?? path }
    private var name: String { (shownPath as NSString).lastPathComponent }
    private var language: SyntaxLanguage { if case .text(let l) = kind { l } else { .plain } }
    private var isMarkdown: Bool { language == .markdown }
    private var isHTML: Bool { ["html", "htm"].contains((shownPath as NSString).pathExtension.lowercased()) }
    /// An HTML file opens as its source; Preview runs it in a sandbox.
    @State private var htmlPreview = false
    private var showsHTMLPreview: Bool { isHTML && htmlPreview && !editing }
    private var showsMarkdownPreview: Bool { isMarkdown && (editing ? markdownEditPreview : !markdownSource) }

    var body: some View {
        Group {
            switch phase {
            case .loading:
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            case .failed(let why):
                StateView(symbol: "doc.questionmark", title: "Can't Open File", message: why, actionTitle: "Try Again") { Task { await load() } }
            case .text:
                ZStack {
                    // While editing, the editor stays under the preview: it holds the unsaved text, its undo and caret.
                    if editing || !showsMarkdownPreview {
                        CodeEditorView(content: content, contentID: contentID, language: language, editable: editing, wraps: wraps,
                                       lineNumbers: lineNumbers, controller: controller)
                            .ignoresSafeArea(.container, edges: .bottom)
                            .opacity(showsMarkdownPreview ? 0 : 1)
                            .accessibilityHidden(showsMarkdownPreview)
                    }
                    if showsMarkdownPreview {
                        MarkdownPreview(source: editing ? controller.text : content, ctx: ctx, path: shownPath)
                    }
                    if showsHTMLPreview {
                        HTMLPreview(source: content, ctx: ctx, path: shownPath).ignoresSafeArea(.container, edges: .bottom)
                    }
                }
            case .confirm:
                StateView(symbol: FileTypes.symbol(forPath: shownPath, isDirectory: false), title: name,
                          message: "\(bytes(file?.size ?? 0)). Melon copies it from \(ctx.computer) to show it on this phone.",
                          actionTitle: "Preview") { startDownload() }
            case .downloading(let received):
                DownloadProgressView(name: name, received: received, total: file?.size ?? 0) { cancelDownload() }
            case .preview(let url):
                preview(url)
            case .streaming:
                if let player { MediaPlayerView(player: player) }
            case .missing:
                MissingFileView(path: shownPath, computer: ctx.computer, suggestions: suggestions) { suggestion = $0 }
            case .noPreview(let url):
                StateView(symbol: FileTypes.symbol(forPath: shownPath, isDirectory: false), title: "No Preview",
                          message: "The phone can't show this kind of file. Save it to Files or share it to open it in another app.",
                          actionTitle: "Save to Files") { actions.perform(.saveToFiles, path: shownPath, ctx: ctx, local: url) }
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
        .fileActions(actions)
        .navigationDestination(item: $suggestion) { p in
            FileEditorView(ctx: ctx, path: p)
        }
        .task { await load() }
        .onDisappear {
            downloadTask?.cancel()
            player?.pause()
            stream?.cancelAll()
        }
    }

    // MARK: Preview

    @ViewBuilder private func preview(_ url: URL) -> some View {
        switch kind {
        case .image:
            if let image { ZoomableImageView(image: image).ignoresSafeArea(.container, edges: .bottom) }
            else { QuickLookPreview(url: url) }
        case .svg: SVGView(url: url).ignoresSafeArea(.container, edges: .bottom)
        case .video, .audio: MediaPlayerView(player: player ?? AVPlayer(url: url))
        case .pdf: PDFPreview(url: url).ignoresSafeArea(.container, edges: .bottom)
        default: QuickLookPreview(url: url)
        }
    }

    // MARK: Toolbar

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        if phase == .text {
            if isMarkdown {
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        if editing {
                            if !markdownEditPreview { controller.endEditing() }
                            markdownEditPreview.toggle()
                        } else {
                            markdownSource.toggle()
                        }
                    } label: {
                        Image(systemName: showsMarkdownPreview ? "doc.plaintext" : "doc.richtext")
                    }
                    .accessibilityLabel(showsMarkdownPreview ? "Show Source" : "Show Preview")
                }
            }
            if isHTML, !editing {
                ToolbarItem(placement: .primaryAction) {
                    Button { htmlPreview.toggle() } label: { Image(systemName: htmlPreview ? "doc.plaintext" : "safari") }
                        .accessibilityLabel(htmlPreview ? "Show Source" : "Show Preview")
                }
            }
            ToolbarItem(placement: .primaryAction) {
                if saving { ProgressView() }
                else if lossy {
                    Text("Read-only").font(.footnote).foregroundStyle(.secondary)
                        .accessibilityHint("This file isn't UTF-8 text")
                }
                else if editing {
                    Button("Save") { Task { await save(force: false) } }.disabled(!controller.isDirty)
                } else {
                    Button("Edit") {
                        let fromPreview = showsMarkdownPreview
                        markdownEditPreview = false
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
                    Button("Save to Files", systemImage: "square.and.arrow.down") { actions.exportURL = textFileURL().map { IdentifiedURL(url: $0) } }
                    Button("Share", systemImage: "square.and.arrow.up") { actions.shareURL = textFileURL().map { IdentifiedURL(url: $0) } }
                    if editing, controller.isDirty {
                        Divider()
                        Button("Revert Changes", systemImage: "arrow.uturn.backward", role: .destructive) {
                            editing = false
                            contentID += 1
                            // Previewing, the editor is gone before it can reload: nothing is unsaved any more.
                            controller.markSaved()
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis")
                }
                .accessibilityLabel("More")
            }
        } else if let source = saveSource {
            ToolbarItem(placement: .primaryAction) { saveMenu(source.local) }
        }
    }

    /// What the Save or Share menu works from, when the file isn't text: the phone's copy, or nothing yet.
    private struct SaveSource { var local: URL? }

    private var saveSource: SaveSource? {
        switch phase {
        case .preview(let url), .noPreview(let url): SaveSource(local: url)
        case .streaming, .confirm: SaveSource(local: nil)
        default: nil
        }
    }

    /// Save to Files (the phone's download), Save to Photos, Share: from the phone's copy, or downloaded first with
    /// progress (a streamed video, a big file not previewed yet).
    private func saveMenu(_ url: URL?) -> some View {
        Menu {
            Button("Save to Files", systemImage: "square.and.arrow.down") { actions.perform(.saveToFiles, path: shownPath, ctx: ctx, local: url) }
            if kind.savesToPhotos {
                Button(kind == .video ? "Save to Photos" : "Save Image to Photos", systemImage: "photo.badge.plus") {
                    actions.perform(.saveToPhotos, path: shownPath, ctx: ctx, local: url)
                }
            }
            Button("Share…", systemImage: "square.and.arrow.up") { actions.perform(.share, path: shownPath, ctx: ctx, local: url) }
            if kind == .svg || kind == .binary || kind == .document, (file?.size ?? 0) <= Self.maxTextBytes {
                Divider()
                Button("Show as Text", systemImage: "doc.plaintext") {
                    kind = .text(kind == .svg ? .xml : SyntaxLanguage.detect(path: shownPath, firstLine: nil))
                    Task { await loadText() }
                }
            }
        } label: {
            Image(systemName: "ellipsis")
        }
        .disabled(actions.transfer != nil)
        .accessibilityLabel("Save or Share")
    }

    // MARK: Loading

    private func load() async {
        phase = .loading
        editing = false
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
            // Video and audio play while they come in; only what AVFoundation can't play is copied over first.
            if kind == .video || kind == .audio, await startStreaming(f) { return }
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

    /// Play from the computer. False when the file can't be played that way (an older Melon without ranged reads, or a
    /// format AVFoundation can't play): it is then copied over and shown as before.
    private func startStreaming(_ f: RemoteFile) async -> Bool {
        let s = RemoteMediaStream(file: f, session: ctx.session)
        guard await MediaPlayerView.isPlayable(s.asset) else { s.cancelAll(); return false }
        stream = s
        player = AVPlayer(playerItem: AVPlayerItem(asset: s.asset))
        phase = .streaming
        return true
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
            if await MediaPlayerView.isPlayable(AVURLAsset(url: url)) {
                player = AVPlayer(url: url)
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
                let stat = try await ctx.session.fsStat(spaceId: ctx.spaceId, path: shownPath)
                if let now = stat["mtime"]?.number, let opened = file?.mtime, abs(now - opened) > 0.5 {
                    conflict = true
                    return
                }
            }
            try await ctx.session.fsWrite(spaceId: ctx.spaceId, path: shownPath, content: text)
            let stat = try? await ctx.session.fsStat(spaceId: ctx.spaceId, path: shownPath)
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
            // Reading a rendered Markdown file there is no editor view to ask.
            try Data((editing ? controller.text : content).utf8).write(to: url)
            return url
        } catch {
            message = error.localizedDescription
            return nil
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

/// A file that isn't there (a stale link, a moved file), and the files of its name elsewhere in the Space to open
/// instead, as the desktop's "Did you mean".
private struct MissingFileView: View {
    let path: String
    let computer: String
    /// nil while searching.
    let suggestions: [String]?
    let open: (String) -> Void

    var body: some View {
        List {
            Section {
                VStack(spacing: 10) {
                    Image(systemName: "doc.questionmark").font(.system(size: 40, weight: .light)).foregroundStyle(.secondary)
                    Text("File Not Found").font(.title3.weight(.semibold))
                    Text("\(path) isn't on \(computer). It may have moved or been deleted.")
                        .font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
                        .textSelection(.enabled)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 12)
                .listRowBackground(Color.clear)
            }
            if let suggestions {
                if !suggestions.isEmpty {
                    Section("Did You Mean") {
                        ForEach(suggestions, id: \.self) { p in
                            Button { open(p) } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: FileTypes.symbol(forPath: p, isDirectory: false))
                                        .foregroundStyle(.secondary).frame(width: 22)
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text((p as NSString).lastPathComponent).foregroundStyle(.primary).lineLimit(1)
                                        let dir = (p as NSString).deletingLastPathComponent
                                        Text(dir.isEmpty ? "Space folder" : dir).font(.caption).foregroundStyle(.secondary)
                                            .lineLimit(1).truncationMode(.head)
                                    }
                                    Spacer(minLength: 0)
                                    Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                                }
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            } else {
                Section {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("Looking for files with this name…").foregroundStyle(.secondary)
                    }
                }
            }
        }
        .accessibilityIdentifier("missing-file")
    }
}
